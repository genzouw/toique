import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';
import { initGA } from './lib/ga';
import { resolveCanonicalUrl } from './lib/canonical-host';
import { removeLegacyAdminAuth } from './lib/admin-auth';

// localStorage はオリジンごとに分かれるため、正規ドメインへ移る前に消す。
// 移った先では、既定ドメインのオリジンに残った値を消せない
removeLegacyAdminAuth();

const canonicalUrl = resolveCanonicalUrl(window.location);
if (canonicalUrl) {
  // 履歴に既定ドメインを残さないよう replace で移る
  window.location.replace(canonicalUrl);
} else {
  initGA();

  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
