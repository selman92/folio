import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  clearScreen: false, // keep Tauri's Rust errors visible
  server: {
    port: 1420, // 5173 sits in a Windows-reserved range (WinNAT) on the dev machine
    strictPort: true,
    watch: { ignored: ['**/src-tauri/**'] },
  },
  test: {
    environment: 'jsdom',
  },
});
