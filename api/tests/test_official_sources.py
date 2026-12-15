"""Synthetic tables only. No network or external fixtures in the automated suite."""

from datetime import date, timedelta
from hashlib import sha256
from http.client import HTTPMessage
from io import BytesIO
from unittest.mock import Mock, call

import pytest

from app import official_sources as source


def history(shanghai=False, page=1):
    # Synthetic dates exercise parsing only. The publisher checks draw schedules.
    reds = (33, 25, 19, 17, 9, 1)
    if shanghai:
        kind = "lottery-history-table--ssq"
        numbers = ('<td><span class="lottery-history-balls--red">' +
                   "".join(f"<i>{n:02}</i>" for n in reds) +
                   '</span></td><td><span class="lottery-history-balls--blue"><i>01</i></span></td>')
    else:
        kind = "history-table"
        numbers = ('<td><div class="balls balls-ssq">' +
                   "".join(f'<span class="ball red">{n}</span>' for n in reds) +
                   '<span class="ball blue">1</span></div></td>')
    start = 100 - (page - 1) * 20
    rows = []
    for n in range(start, start - (100 if shanghai else 20), -1):
        day = date(2026, 1, 1) + timedelta(days=n - 1)
        rows.append(f"<tr><td>2026{n:03}</td><td>{day}({source.WEEKDAYS[day.weekday()]})</td>"
                    f"{numbers}<td>0123456789</td></tr>")
    return ('<table><tr><td>2026999</td></tr></table>'
            f'<table class="lottery-table {kind}"><thead><tr><th>期号</th></tr></thead>'
            f'<tbody>{"".join(rows)}</tbody></table>')


def test_fetch_checks_fixed_pages_once_in_order_and_retains_provenance(monkeypatch):
    pages = {source.SH_URL: history(True).encode()}
    pages.update({url: history(page=i).encode() for i, url in enumerate(source.GX_URLS, 1)})
    load, wait = Mock(side_effect=pages.__getitem__), Mock()
    monkeypatch.setattr(source, "_download", load)
    monkeypatch.setattr(source, "sleep", wait)
    gx, sh = source.fetch()
    assert load.call_args_list == [call(url) for url in pages]
    assert wait.call_args_list == [call(1)] * 4
    assert len(gx) == len(sh) == 100
    for i, (left, right) in enumerate(zip(gx, sh, strict=True)):
        assert left.code == right.code == f"2026{i + 1:03}"
        assert left.draw_date == right.draw_date == date(2026, 1, 1) + timedelta(days=i)
        assert left.reds == right.reds == (1, 9, 17, 19, 25, 33)
        assert left.blue == right.blue == 1
        assert left.source_ref == source.GX_URLS[4 - i // 20]
        assert right.source_ref == source.SH_URL
        for item in left, right:
            assert item.source_digest == sha256(pages[item.source_ref]).hexdigest()


def test_repeated_page_is_not_a_complete_window(monkeypatch):
    monkeypatch.setattr(source, "_download", lambda url: history(url == source.SH_URL).encode())
    monkeypatch.setattr(source, "sleep", lambda seconds: None)
    with pytest.raises(source.SourceError):
        source.fetch()


@pytest.mark.parametrize("old,new", [
    ("history-table", "other-table"), ("balls-ssq", "balls-other"),
    ("2026100", "2026099"), ("2026100", "2026000"), ("2026100", "2025100"),
    ("2026-04-10(五)", "2026-04-10(日)"), ("2026-04-10", "2026-02-30"),
    ("red\">33", "red\">09"), ("red\">33", "red\">34"), ("red\">33", "red\">0"),
    ("blue\">1", "blue\">17"), ("blue\">1", "red\">1"),
    ('<span class="ball blue">1</span>', ''), ("</tbody>", ""), ("</tbody></table>", "</tbody>"),
])
def test_reject_malformed_guangxi(old, new):
    page = history().replace(old, new, 1)
    with pytest.raises(source.SourceError):
        source.parse_guangxi(page.encode(), 1)


@pytest.mark.parametrize("old,new", [
    ("table--ssq", "table--other"), ("balls--red", "balls--blue"),
    ("balls--blue", "balls--red"), ("<i>01</i>", "01"), ("<i>09</i>", "<i>09</i><i>02</i>"),
    ("<i>09</i>", "<i>०९</i>"), ("<i>09</i>", "<i>09一</i>"),
])
def test_reject_malformed_shanghai(old, new):
    with pytest.raises(source.SourceError):
        source.parse_shanghai(history(True).replace(old, new, 1).encode())


@pytest.mark.parametrize("page", [b"", b"\xff", b"<script>2026001</script>", b"x" * (source.MAX_PAGE + 1)],
                         ids=["empty", "encoding", "wrong-page", "size"])
def test_reject_non_history(page):
    with pytest.raises(source.SourceError):
        source.parse_shanghai(page)


class Reply(BytesIO):
    def __init__(self, content=b"data"):
        super().__init__(content)
        self.status = 200
        self.length = len(content)
        self.headers = HTTPMessage()
        self.headers["Content-Type"] = "text/html; charset=utf-8"

    def getheader(self, *args):
        return self.headers.get(*args)

    def read1(self, amount):
        chunk = super().read1(amount)
        if self.length is not None:
            self.length -= len(chunk)
        return chunk


@pytest.fixture
def https(monkeypatch):
    transport = Mock()
    transport.return_value.getresponse.return_value = Reply()
    monkeypatch.setattr(source, "HTTPSConnection", transport)
    return transport


def test_direct_https_request_no_session(https):
    assert source._download(source.SH_URL) == b"data"
    https.assert_called_once_with("www.swlc.net.cn", timeout=source.TIMEOUT)
    request = https.return_value.request.call_args
    assert request.args == ("GET", "/lottery/ssq.html?limit=100&view=previous")
    assert set(request.kwargs["headers"]) == {"User-Agent", "Accept"}
    https.return_value.close.assert_called_once()


def test_untrusted_address_never_opens_a_connection(https):
    with pytest.raises(source.SourceError):
        source._download(source.SH_URL + "&extra=1")
    https.assert_not_called()


@pytest.mark.parametrize("status", [302, 403, 429, 503])
def test_no_redirect_or_retry_on_upstream_failure(https, status):
    reply = https.return_value.getresponse.return_value
    reply.status = status
    reply.headers["Location"] = source.GX_URLS[0]
    with pytest.raises(source.SourceError):
        source.fetch()
    assert https.call_count == 1 and reply.closed
    https.return_value.close.assert_called_once()


@pytest.mark.parametrize("problem", ["type", "encoding", "size", "streamed-size", "truncated", "deadline", "timeout"])
def test_bad_response_aborts_and_closes_connection(https, problem, monkeypatch):
    reply = https.return_value.getresponse.return_value
    if problem == "type":
        reply.headers.replace_header("Content-Type", "text/plain")
    elif problem == "encoding":
        reply.headers["Content-Encoding"] = "gzip"
    elif problem == "size":
        reply.length = source.MAX_PAGE + 1
    elif problem == "streamed-size":
        oversized = Reply(b"x" * (source.MAX_PAGE + 1))
        oversized.length = None
        https.return_value.getresponse.return_value = oversized
    elif problem == "truncated":
        reply.length += 1
    elif problem == "deadline":
        monkeypatch.setattr(source, "monotonic", Mock(side_effect=[0, source.TIMEOUT + 1]))
    else:
        https.return_value.request.side_effect = TimeoutError("internal diagnostic")
    with pytest.raises(source.SourceError) as exc:
        source._download(source.GX_URLS[0])
    assert "internal diagnostic" not in str(exc.value)
    https.return_value.close.assert_called_once()
