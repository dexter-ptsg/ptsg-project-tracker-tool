import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource-variable/geist';
import '@fontsource-variable/geist-mono';
import App from './App';
import { Login } from './Login';
import { StoreProvider } from './store';
import './styles.css';
import { applyTheme } from './theme';

applyTheme(); // before the first paint, so a chosen theme doesn't flash the system one

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <StoreProvider signedOut={(session) => <Login session={session} />}>
      <App />
    </StoreProvider>
  </StrictMode>,
);
