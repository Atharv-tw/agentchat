import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';

// No StrictMode: its double mount in dev races drei's <Html> portals (each is its own React root)
// and can drop a name tag for good.
createRoot(document.getElementById('root')!).render(<App />);
