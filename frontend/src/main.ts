import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import './style.css';
import { useLightsStore } from './stores/lightsStore';

const app = createApp(App);
const pinia = createPinia();

app.use(pinia);

// Load lights from storage when app initializes
const lightsStore = useLightsStore();
lightsStore.loadFromStorage();

app.mount('#app');

