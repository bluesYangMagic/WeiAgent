/**
 * 渲染进程入口：把 React 应用挂载到 `#root`。
 */
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles/globals.css'

const container = document.getElementById('root')
if (!container) throw new Error('未找到应用挂载点')

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>
)
