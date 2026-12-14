// Build-time only. A URL, browser setting or sample must never enable replay.
export const replayEnabled = (import.meta.env.DEV && import.meta.env.MODE === 'development') ||
  import.meta.env.MODE === 'account' ||
  (import.meta.env.MODE === 'guest' && import.meta.env.SHICAI_REPLAY === true)
