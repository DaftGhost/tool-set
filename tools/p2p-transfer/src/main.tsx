import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { P2pTransferApp } from './App.tsx'
import './styles.css'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <P2pTransferApp />
  </StrictMode>,
)
