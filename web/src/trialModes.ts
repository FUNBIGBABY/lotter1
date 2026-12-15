// These entry points are selected at build time, never by URL or browser storage.
export const personal = import.meta.env.MODE === 'personal'
export const profileLabel = personal ? '个人' : '账号'
export const conversations = personal || import.meta.env.MODE === 'conversation'
export const accountEnabled = conversations || import.meta.env.MODE === 'account'
export const assistantEnabled = conversations || import.meta.env.MODE === 'assistant'
