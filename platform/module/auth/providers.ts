import 'server-only';
import { plugins } from '../integrations/plugins.mjs';

export function oidcEnabled() {
  return plugins().oidc;
}
