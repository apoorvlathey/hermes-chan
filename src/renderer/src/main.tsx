import './styles.css'

import { createRoot } from 'react-dom/client'

import { App } from './App'
import { Settings } from './Settings'
import { boot } from './store'

const root = createRoot(document.getElementById('root')!)
if (location.hash === '#settings') root.render(<Settings />)
else {
  void boot()
  root.render(<App />)
}
