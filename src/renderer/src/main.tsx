import '@fontsource-variable/newsreader/index.css';
import '@fontsource-variable/noto-serif-sc/index.css';
import '@fontsource-variable/manrope/index.css';
import '@fontsource-variable/noto-sans-sc/index.css';

import './styles/tokens.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/inventory.css';
import './styles/inspector.css';
import './styles/views.css';
import './styles/dialogs.css';
import './styles/command.css';

import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';

const container = document.getElementById('root');
if (!container) {
  throw new Error('SkillShelf renderer could not find its mount point.');
}

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
