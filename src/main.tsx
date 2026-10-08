import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { Overlay } from './overlay/Overlay.tsx'

// ?overlay=1 is the desktop app's transparent hand-as-mouse layer, not JARVIS.
const isOverlay = new URLSearchParams(location.search).has('overlay')

// Deliberately no StrictMode: its double-invoked effects would open the
// microphone and arm the wake-word engine twice, and the second subscription
// steals the audio stream from the first.
createRoot(document.getElementById('root')!).render(isOverlay ? <Overlay /> : <App />)
