import { orcaPluginFiles } from '@/module/orca/plugin-files';
import { withBase } from './basePath';

function endpoint() {
  return new URL(withBase('/api/orca/connection'), window.location.origin).href;
}

export function orcaRegistrationLink(token: string) {
  return `${endpoint()}#${token}`;
}

// Bundle the public URL observed by the browser, including the deployment prefix.
// No team, user or registration credentials are included in the download.
export async function downloadOrcaPlugin() {
  const { default: JSZip } = await import('jszip');
  const archive = new JSZip();
  const folder = archive.folder('weacon-connector')!;
  await Promise.all(orcaPluginFiles.map(async file => {
    const response = await fetch(withBase(`/orca-plugin/${file}`), { cache: 'no-store', redirect: 'error' });
    if (!response.ok) throw new Error('插件下载失败');
    folder.file(file, await response.arrayBuffer());
  }));
  folder.file('weacon.json', JSON.stringify({ endpoint: endpoint() }));
  const url = URL.createObjectURL(await archive.generateAsync({ type: 'blob' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'weacon-connector.zip';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
