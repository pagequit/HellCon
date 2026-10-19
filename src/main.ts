import { createApp } from 'vue';
import App from './App.vue';
import { takeFragment } from './lib/invitations.ts';
import './style.css';

// Read and clear an invitation fragment before anything else can see the URL.
createApp(App, { initialCode: takeFragment() }).mount('#app');
