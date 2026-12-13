import '@fontsource/instrument-serif/400.css';
import '@fontsource-variable/dm-sans';
import '@fontsource-variable/jetbrains-mono';
import './styles/tokens.css';
import './styles/base.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { applyTheme, useApp } from './app/state';
import { ClientProvider, createClient } from './client';

applyTheme(useApp.getState().theme); // before first paint, so there is no theme flash

// The webview's own right-click menu (Back, Reload, Inspect…) never shows; Folio's own
// context menus open from their React handlers, which run before this. Text fields included,
// at the owner's request: Ctrl+X/C/V still work there.
document.addEventListener('contextmenu', (e) => e.preventDefault());

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ClientProvider client={createClient()}>
      <App />
    </ClientProvider>
  </StrictMode>,
);
