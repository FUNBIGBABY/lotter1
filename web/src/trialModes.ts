// These entry points are selected at build time, never by URL or browser storage.
export const conversations = import.meta.env.MODE === 'conversation'
export const accountEnabled = conversations || import.meta.env.MODE === 'account'
export const assistantEnabled = conversations || import.meta.env.MODE === 'assistant'
