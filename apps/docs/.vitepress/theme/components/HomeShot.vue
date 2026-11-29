<script setup lang="ts">
// The home page's product shot, in the slot the default theme keeps under the hero: the dashboard's Home, light and
// dark, in a browser frame that opens the live demo. The image is the docs gallery's `home` scene.
const demo = 'https://piwitests.dev/demo/'
</script>

<template>
  <div class="home-shot-wrap">
    <a class="home-browser" :href="demo" aria-label="Open the live demo">
      <span class="home-browser-bar" aria-hidden="true">
        <span class="home-browser-dots"><i /><i /><i /></span>
        <span class="home-browser-url">piwitests.dev/demo</span>
      </span>
      <img
        src="/screenshots/home.png"
        width="1152"
        height="648"
        alt="The dashboard's Home, light and dark: every project's pass rate and latest runs, the failing ones first, and the live activity across them"
      />
    </a>
    <p class="home-shot-caption">
      The live demo runs in your browser on sample projects: every page, no sign-in.
      <a :href="demo">Open it</a>
    </p>
  </div>
</template>
