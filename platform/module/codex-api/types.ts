export interface ApiModel {
  id: string;
  name: string;
  enabled: boolean;
  images: boolean;
  efforts: string[];
}
export interface ApiProvider {
  id: string;
  name: string;
  baseUrl: string;
  version: string;
  keySuffix: string;
  models: ApiModel[];
}
export interface ApiSettings {
  available: boolean;
  enabled: boolean;
  revision: number;
  providers: ApiProvider[];
}
export interface ApiBinding {
  providerId: string;
  version: string;
  modelId: string;
}
export function sameApiBinding(left: ApiBinding | undefined, right: ApiBinding | undefined): boolean {
  return left?.providerId === right?.providerId && left?.version === right?.version && left?.modelId === right?.modelId;
}
export function apiModelAlias(binding: ApiBinding): string {
  return `weacon-api:${binding.providerId}:${encodeURIComponent(binding.modelId)}`;
}
