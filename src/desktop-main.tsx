import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import { DesktopAppView } from './components/DesktopAppView';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <DesktopAppView />
  </StrictMode>
);
