<script setup lang="ts">
// The home page's product shot, in the slot the default theme keeps under the hero: the dashboard's Home, light and
// dark, in a browser frame that opens the live demo. The image is the docs gallery's `home` scene. The demo is
// deployed beside the docs at /demo/, so the link opens in a new tab: a link with a target is one VitePress's router
// leaves to the browser instead of loading it as a docs page.
const demo = 'https://piwitests.dev/demo/'
</script>

<template>
  <div class="home-shot-wrap">
    <a class="home-browser" :href="demo" target="_blank" rel="noreferrer">
      <span class="home-browser-bar" aria-hidden="true">
        <span class="home-browser-dots"><i /><i /><i /></span>
        <span class="home-browser-url">piwitests.dev/demo</span>
      </span>
      <img
        src="/screenshots/home.png"
        width="1152"
        height="648"
        alt="Open the live demo: the dashboard's Home, light and dark, with every project's pass rate and latest runs, the failing ones first, and the live activity across them"
      />
    </a>
    <p class="home-shot-caption">The live demo runs in your browser on sample projects: every page, no sign-in.</p>
  </div>
</template>
