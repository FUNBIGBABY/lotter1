// These entry points are selected at build time, never by URL or browser storage.
export const live = import.meta.env.MODE === 'live'
export const unifiedEntry = live && import.meta.env.VITE_AI25 !== '0'
export const personal = live || import.meta.env.MODE === 'personal'
export const assistantSource = live ? 'snapshot' : 'sample'
export const profileLabel = personal ? '个人' : '账号'
export const conversations = personal || import.meta.env.MODE === 'conversation'
export const accountEnabled = conversations || import.meta.env.MODE === 'account'
export const assistantEnabled = conversations || import.meta.env.MODE === 'assistant'
