import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.js'],
    // Tests must never reach a real backend: unset so the code falls back to its default URL.
    env: { VITE_API_URL: '' },
  },
})
