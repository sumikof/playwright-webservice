import { createRoot } from 'react-dom/client'
const which = new URLSearchParams(location.search).get('g')
const mod = await (which === 'glide' ? import('./glide') : which === 'ag' ? import('./ag') : which === 'revo' ? import('./revo') : import('./own'))
const root = createRoot(document.getElementById('root')!)
performance.mark('mount-start')
root.render(<div id="host"><mod.default /></div>)
