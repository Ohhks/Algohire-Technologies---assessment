import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    proxy: {
      '/api/ops': 'http://localhost:4002',
      '/api/qr': 'http://localhost:4003',
      '/api/admit-status': 'http://localhost:4003',
      '/api/admit-card': 'http://localhost:4003',
      '/api/results': 'http://localhost:4003',
      '/api/merit': 'http://localhost:4003',
      '/api/departments': 'http://localhost:4003',
      '/api/admin': 'http://localhost:4003',
      '/api/notifications': 'http://localhost:4004',
      '/api': 'http://localhost:4001',
      '/sim': 'http://localhost:4005',
    },
  },
});
