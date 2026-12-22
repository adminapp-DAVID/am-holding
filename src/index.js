import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import App from './App';
import AvisoVersionNueva from './components/AvisoVersionNueva';
import AutorizarConector from './AutorizarConector';
import { esRutaConsentimiento } from './conectorClaude';

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(
  <React.StrictMode>
    {/* /oauth/consent: página para autorizar el conector de Claude (sin el resto de la app). */}
    {esRutaConsentimiento(window.location.pathname) ? <AutorizarConector /> : (<>
      <App />
      <AvisoVersionNueva />
    </>)}
  </React.StrictMode>
);
