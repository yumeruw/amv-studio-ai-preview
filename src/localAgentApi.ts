import type { SemanticProgress } from './projectApi';
import { Channel, invoke } from '@tauri-apps/api/core';
import { useEffect, useState } from 'react';
import type { AgentMessage } from './localEditingAgent';

export type AgentDevice = 'cpu' | 'cuda';
export type AgentResources = { mode: 'economy' | 'auto' | 'keep'; idleSeconds: number;
  contextTokens: number | null; autoCompact: boolean; compactAt: number; preload: boolean };
export const agentContextSizes = [4096, 8192, 16384, 32768, 65536, 131072];
export const validContextSize = (value: number) => Number.isInteger(value) && value >= 4096 && value <= 131072;
const resourcePreference = 'amv.agent.resources';
const contextPreference = 'amv.agent.context.qwen3.5-9b-q4_k_m';
export function readAgentResources(): AgentResources {
  const defaults: AgentResources = { mode: 'auto', idleSeconds: 90, contextTokens: null, autoCompact: true, compactAt: 75, preload: false };
  try {
    const saved = JSON.parse(localStorage.getItem(resourcePreference) ?? 'null') as Partial<AgentResources> | null;
    const size = Number(localStorage.getItem(contextPreference));
    if (saved && saved.mode && ['economy', 'auto', 'keep'].includes(saved.mode) && Number.isInteger(saved.idleSeconds)
      && saved.idleSeconds! >= 15 && saved.idleSeconds! <= 900) {
      return { mode: saved.mode, idleSeconds: saved.idleSeconds!, contextTokens: validContextSize(size) ? size : null,
        autoCompact: saved.autoCompact !== false,
        compactAt: Number.isInteger(saved.compactAt) && saved.compactAt! >= 50 && saved.compactAt! <= 90 ? saved.compactAt! : 75,
        preload: saved.preload === true };
    }
  } catch { /* Use defaults if preferences are unavailable. */ }
  return defaults;
}
export function saveAgentResources(resources: AgentResources) {
  const { contextTokens, ...general } = resources;
  try {
    localStorage.setItem(resourcePreference, JSON.stringify(general));
    if (contextTokens === null) localStorage.removeItem(contextPreference);
    else localStorage.setItem(contextPreference, String(contextTokens));
  } catch { /* Preferences may be unavailable. */ }
}
export type AgentPack = { device: AgentDevice; bytes: number; download_bytes: number; installed: boolean; recommended: boolean; needs_vc_runtime?: boolean;
  automatic_context: number; estimated_context_budget: number | null };
export type AgentUsage = { promptTokens: number; completionTokens: number };
export type AgentRuntime = { state: 'unloaded' | 'loading' | 'ready' | 'active' | 'waiting'; device: AgentDevice | null;
  contextTokens: number | null; memoryRisk: boolean };
export const agentStatus = () => invoke<AgentPack[]>('agent_status');
export const agentRuntimeStatus = () => invoke<AgentRuntime>('agent_runtime_status');
export const preloadAgent = (id: string, device: AgentDevice, resources: AgentResources) =>
  invoke<void>('preload_agent', { id, device, resources: resources.mode === 'economy' ? { ...resources, mode: 'auto' } : resources });
export const unloadAgent = () => invoke<void>('unload_agent');
export function useAgentRuntime(enabled: boolean) {
  const [runtime, setRuntime] = useState<AgentRuntime>();
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const status = await agentRuntimeStatus();
        if (active) setRuntime(status);
      } catch {
        if (active) setRuntime(undefined);
      }
      if (active) timer = setTimeout(read, 1500);
    };
    void read();
    return () => { active = false; clearTimeout(timer); };
  }, [enabled]);
  return runtime;
}
export const startAgent = (id: string, device: AgentDevice, sessionId: string, documentId: string, sources: string[], resources: AgentResources) =>
  invoke<number>('start_agent', { id, device, sessionId, documentId, sources, resources });
export const stopAgent = (id: string) => invoke<void>('stop_agent', { id });
export const finishAgent = (id: string) => invoke<void>('finish_agent', { id });
export const removeAgentPack = () => invoke<void>('remove_agent_pack');
export const agentCompletion = (id: string, sessionId: string, documentId: string, messages: AgentMessage[], tools: object[], schema?: object) =>
  invoke<{ message: unknown; usage: AgentUsage | null }>('agent_completion', { id, sessionId, documentId, messages, tools, schema });
export const agentFrames = (id: string, sessionId: string, documentId: string, source: string, timestampsUs: number[]) =>
  invoke<{ revision: string; images: string[] }>('agent_frames', { id, sessionId, documentId, source, timestampsUs });

export async function composeSequenceImages(rows: string[][]): Promise<string> {
  const images = await Promise.all(rows.flat().map(async (url) => {
    const image = new Image();
    const prefix = 'data:image/jpeg;base64,';
    if (!url.startsWith(prefix)) throw new Error('sourceUnavailable');
    const bytes = Uint8Array.from(atob(url.slice(prefix.length)), (character) => character.charCodeAt(0));
    const objectUrl = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }));
    try {
      image.src = objectUrl;
      await image.decode();
      return image;
    } finally { URL.revokeObjectURL(objectUrl); }
  }));
  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = rows.length * 208;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('sourceUnavailable');
  context.fillStyle = '#18131e';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.font = 'bold 18px sans-serif';
  images.forEach((image, index) => {
    const column = index % 2;
    const row = Math.floor(index / 2);
    const scale = Math.min(320 / image.width, 180 / image.height);
    const width = image.width * scale;
    const height = image.height * scale;
    context.fillStyle = '#fff';
    context.fillText(`${row + 1}${column ? 'B' : 'A'}`, column * 320 + 12, row * 208 + 20);
    context.drawImage(image, column * 320 + (320 - width) / 2, row * 208 + 26 + (180 - height) / 2, width, height);
  });
  return canvas.toDataURL('image/jpeg', 0.8);
}
export const installAgentPack = (id: string, device: AgentDevice, onProgress: (progress: SemanticProgress) => void, verifyRuntime = false) => {
  const progress = new Channel<SemanticProgress>();
  progress.onmessage = onProgress;
  return invoke<void>('install_agent_pack', { id, device, progress, verifyRuntime });
};
