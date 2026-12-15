import { createRoot } from 'react-dom/client';
import { App } from './App';
import '../theme.css';

const el = document.getElementById('root')!;
createRoot(el).render(<App />);
