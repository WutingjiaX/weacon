import fs from 'node:fs';

interface ForwardPortEntry {
  local_port?: unknown;
  cloud_port_port?: unknown;
}

interface ForwardPortFile {
  exposed?: unknown;
}

export interface AdvertisedEndpoint {
  ip: string;
  port: number;
}

export function readCloudIdeEndpoint(
  localPort: number,
  hostIp = process.env.MY_HOST_IP,
  mappingPath = process.env.WEACON_PORT_MAPPING_FILE,
): AdvertisedEndpoint {
  const ip = hostIp?.trim();
  if (!ip) throw new Error('MY_HOST_IP is not set');

  if (!mappingPath) throw new Error('Set WEACON_PORT_MAPPING_FILE for --cloud-ide');
  const data = JSON.parse(fs.readFileSync(mappingPath, 'utf8')) as ForwardPortFile;
  const exposed = Array.isArray(data.exposed) ? data.exposed as ForwardPortEntry[] : [];
  const match = exposed.find((entry) => entry.local_port === localPort);
  if (!match || !Number.isInteger(match.cloud_port_port) || Number(match.cloud_port_port) <= 0) {
    throw new Error(`no external mapping for local port ${localPort}`);
  }
  return { ip, port: Number(match.cloud_port_port) };
}

/** The Cloud IDE may publish its forwarding entry shortly after the listener starts. */
export async function waitForCloudIdeEndpoint(
  localPort: number,
  timeoutMs = 30_000,
  retryMs = 250,
): Promise<AdvertisedEndpoint> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  do {
    try {
      return readCloudIdeEndpoint(localPort);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  } while (Date.now() < deadline);
  throw new Error(`Cloud IDE endpoint resolution failed: ${lastError instanceof Error ? lastError.message : lastError}`);
}
