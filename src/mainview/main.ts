import { bootstrapRenderer } from '@mcp-gateway/mainview/bootstrap';

import './styles/styles.css';

bootstrapRenderer({
  appName: import.meta.env.VITE_APP_NAME,
  dev: Boolean(import.meta.env.DEV),
});
