import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import './app.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 選択肢の小窓は、外側を押すか Esc で閉じる。開いたままだと、次の欄を覆う
const close = (keep?: EventTarget | null): boolean => {
  const open = [...document.querySelectorAll<HTMLDetailsElement>('details.options[open]')].filter((d) => !(keep instanceof Node && d.contains(keep)))
  for (const d of open) d.open = false
  return open.length > 0
}
document.addEventListener('pointerdown', (e) => close(e.target), true)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && close()) { e.preventDefault(); e.stopPropagation() } }, true)
