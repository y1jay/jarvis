import { createRoot } from 'react-dom/client'
import { App } from './App'
import { OrbView } from './OrbView'
import './styles.css'

// 바탕화면 홀로그램 창은 같은 화면 파일을 #orb 로 연다 → 홀로그램만
const isOrb = location.hash === '#orb'
if (isOrb) document.documentElement.classList.add('orb-mode')
createRoot(document.getElementById('root')!).render(isOrb ? <OrbView /> : <App />)
