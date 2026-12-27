import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { DashboardApp } from './components/dashboard-app'
import './index.css'

const rootElement = document.getElementById('root')
if (rootElement !== null) {
  createRoot(rootElement).render(
    <StrictMode>
      <DashboardApp />
    </StrictMode>,
  )
}
