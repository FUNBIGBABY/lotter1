import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './styles.css'
import './features/marks.css'
import './features/picker.css'
import './features/book.css'
import './features/export.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode><App /></StrictMode>,
)
