"""Bounded, read-only readers for two public SSQ history tables. No session data."""

import re
from dataclasses import dataclass, field
from datetime import date
from hashlib import sha256
from html.parser import HTMLParser
from http.client import HTTPException, HTTPSConnection
from time import monotonic, sleep
from urllib.parse import urlsplit

GX_URLS = tuple(f"https://www.gxcaipiao.com.cn/notice/list/ssq/{n}.html" for n in range(1, 6))
SH_URL = "https://www.swlc.net.cn/lottery/ssq.html?limit=100&view=previous"
MAX_PAGE = 256 * 1024
TIMEOUT = 8
WEEKDAYS = "一二三四五六日"


class SourceError(RuntimeError):
    """A safe public error. Never expose the response body or transport exception."""


@dataclass(frozen=True)
class Draw:
    code: str
    draw_date: date
    reds: tuple[int, ...]
    blue: int
    source_ref: str
    source_digest: str


def _require(condition):
    if not condition:
        raise SourceError("开奖页面格式或号码异常，请核实来源。")


@dataclass
class _Cell:
    text: str = ""
    balls: list[tuple[str, int]] = field(default_factory=list)


class _History(HTMLParser):
    """Only collect tbody cells of the SSQ table. Keep red/blue markup separate."""

    def __init__(self, shanghai: bool):
        super().__init__()
        self.shanghai = shanghai
        self.rows: list[list[_Cell]] = []
        self.table = self.body = self.done = False
        self.row: list[_Cell] | None = None
        self.cell: _Cell | None = None
        self.color: str | None = None
        self.ball: str | None = None

    def handle_starttag(self, tag, attrs):
        classes = set((dict(attrs).get("class") or "").split())
        if tag == "table":
            target = "lottery-history-table--ssq" if self.shanghai else "history-table"
            _require(not self.table)
            if target in classes:
                _require(not self.done)
                self.table = True
        if not self.table:
            return
        if tag == "tbody":
            _require(not self.body and not self.rows)
            self.body = True
        elif not self.body:
            return
        elif tag == "tr":
            _require(self.row is None and len(self.rows) < 100)
            self.row = []
        elif tag == "td":
            _require(self.cell is None and self.row is not None and len(self.row) < 16)
            self.cell = _Cell()
        elif self._number_column():
            if tag == "span":
                _require(self.color is None)
                prefix = "lottery-history-balls--" if self.shanghai else ""
                colors = [c for c in ("red", "blue") if prefix + c in classes]
                _require(len(colors) == 1 and (self.shanghai or "ball" in classes))
                self.color = colors[0]
                if not self.shanghai:
                    self.ball = ""
            elif self.shanghai and tag == "i":
                _require(self.color is not None and self.ball is None)
                self.ball = ""
            else:
                _require(not self.shanghai and tag == "div" and "balls-ssq" in classes)

    def _number_column(self):
        return self.cell is not None and len(self.row) in ((2, 3) if self.shanghai else (2,))

    def handle_data(self, data):
        if self.ball is not None:
            self.ball += data
        elif self._number_column():
            _require(not data.strip())
        elif self.cell is not None and len(self.row) < 2:
            self.cell.text += data

    def handle_endtag(self, tag):
        if not self.table:
            return
        if tag == "table":
            _require(not self.body and self.rows)
            self.table, self.done = False, True
        elif self.body:
            if tag == "tbody":
                _require(self.row is None)
                self.body = False
            elif tag == "tr":
                _require(self.row is not None and self.cell is None)
                self.rows.append(self.row)
                self.row = None
            elif tag == "td":
                _require(self.cell is not None and self.color is None and self.ball is None)
                self.row.append(self.cell)
                self.cell = None
            elif self._number_column():
                if tag == ("i" if self.shanghai else "span"):
                    _require(self.ball is not None and re.fullmatch(r"[0-9]{1,2}", self.ball.strip()))
                    self.cell.balls.append((self.color, int(self.ball)))
                    self.ball = None
                if tag == "span":
                    _require(self.color is not None and self.ball is None)
                    self.color = None


def _draw(row: list[_Cell], url: str, digest: str) -> Draw:
    _require(len(row) >= (4 if url == SH_URL else 3))
    code = row[0].text.strip()
    _require(re.fullmatch(r"20[0-9]{5}", code) and code[-3:] != "000")
    stamp = re.fullmatch(r"([0-9]{4}-[0-9]{2}-[0-9]{2})\(([一二三四五六日])\)", row[1].text.strip())
    _require(stamp)
    day = date.fromisoformat(stamp[1])
    _require(str(day.year) == code[:4] and WEEKDAYS[day.weekday()] == stamp[2])
    if url == SH_URL:
        reds, blue = row[2].balls, row[3].balls
    else:
        reds, blue = row[2].balls[:6], row[2].balls[6:]
    _require(len(reds) == 6 and all(color == "red" and 1 <= n <= 33 for color, n in reds))
    _require(len(blue) == 1 and blue[0][0] == "blue" and 1 <= blue[0][1] <= 16)
    numbers = tuple(sorted({n for _, n in reds}))
    _require(len(numbers) == 6)
    return Draw(code, day, numbers, blue[0][1], url, digest)


def _descending(rows: list[Draw]):
    # Do not bridge a missing issue. The publisher verifies calendar adjacency.
    _require(all(a.code > b.code and a.draw_date > b.draw_date for a, b in zip(rows, rows[1:])))


def _parse(body: bytes, url: str) -> list[Draw]:
    _require(isinstance(body, bytes) and 0 < len(body) <= MAX_PAGE)
    table = _History(url == SH_URL)
    try:
        table.feed(body.decode("utf-8-sig"))
        table.close()
        _require(table.done and len(table.rows) == (100 if url == SH_URL else 20))
        digest = sha256(body).hexdigest()
        rows = [_draw(row, url, digest) for row in table.rows]
        _descending(rows)
        return rows
    except (ValueError, AssertionError):
        raise SourceError("开奖页面编码、日期或结构异常。") from None


def parse_guangxi(body: bytes, page: int) -> list[Draw]:
    _require(type(page) is int and 1 <= page <= len(GX_URLS))
    return _parse(body, GX_URLS[page - 1])


def parse_shanghai(body: bytes) -> list[Draw]:
    return _parse(body, SH_URL)


def _download(url: str) -> bytes:
    # Use only hard-coded HTTPS pages. Do not follow redirects, load subresources,
    # reuse cookies or accept an address from the browser or an upstream response.
    _require(url in GX_URLS or url == SH_URL)
    target = urlsplit(url)
    path = target.path + ("?" + target.query if target.query else "")
    conn = HTTPSConnection(target.hostname, timeout=TIMEOUT)
    deadline = monotonic() + TIMEOUT
    try:
        conn.request("GET", path, headers={"User-Agent": "Shicai/1.0 (personal draw archive)", "Accept": "text/html"})
        with conn.getresponse() as response:
            if response.status != 200:
                raise SourceError("开奖来源暂不可用，稍后再检查。")
            _require(response.headers.get_content_type() == "text/html")
            _require(response.getheader("Content-Encoding", "identity").lower() == "identity")
            _require(response.length is None or response.length <= MAX_PAGE)
            data = bytearray()
            while len(data) <= MAX_PAGE and monotonic() < deadline:
                chunk = response.read1(min(16384, MAX_PAGE + 1 - len(data)))
                if not chunk:
                    _require(response.length in (None, 0))
                    return bytes(data)
                data.extend(chunk)
            raise SourceError("开奖页面过大或响应超时。")
    except (OSError, HTTPException, ValueError):
        raise SourceError("无法连接开奖来源或读取响应。") from None
    finally:
        conn.close()


def fetch() -> tuple[list[Draw], list[Draw]]:
    """One check, exactly six GETs at most. Both windows are returned oldest first."""
    shanghai = parse_shanghai(_download(SH_URL))
    guangxi = []
    for page, url in enumerate(GX_URLS, 1):
        if page > 1:
            sleep(1)
        guangxi.extend(parse_guangxi(_download(url), page))
    _descending(guangxi)
    return guangxi[::-1], shanghai[::-1]
