import { AsyncLocalStorage } from 'node:async_hooks';

export const mcpClientName = new AsyncLocalStorage<string | undefined>();
