<template>
  <div class="app">
    <header class="app-header">
      <h1>🎄 Haddix Christmas Light Show</h1>
    </header>

    <main class="app-main">
      <NowPlaying />
    </main>
  </div>
</template>

<script setup lang="ts">
import NowPlaying from './components/NowPlaying.vue';
</script>

<style>
* {
  margin: 0;
  padding: 0;
  box-sizing: border-box;
}

body {
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
  background: #f5f5f5;
  color: #333;
}

.app {
  min-height: 100vh;
}

.app-header {
  background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
  color: white;
  padding: 30px 20px;
  text-align: center;
  box-shadow: 0 2px 10px rgba(0,0,0,0.1);
}

.app-header h1 {
  font-size: 2.5em;
  margin-bottom: 10px;
}

.app-header p {
  font-size: 1.1em;
  opacity: 0.9;
}

.app-main {
  max-width: 1200px;
  margin: 0 auto;
  padding: 20px;
}

@media (max-width: 420px) {
  .app-header {
    padding: 20px 12px;
  }

  .app-header h1 {
    font-size: 1.6em;
    margin-bottom: 0;
  }

  .app-main {
    padding: 12px;
  }
}
</style>
