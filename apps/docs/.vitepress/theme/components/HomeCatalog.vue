<script setup lang="ts">
// The feature catalog's cards on the home page, one per group, where the page places this component: the cards come
// from `landingCards()`, set as `catalog` in the page's front matter by transformPageData (.vitepress/config.mts).
import { useData } from 'vitepress'
import { VPFeatures } from 'vitepress/theme'

const { frontmatter } = useData()
</script>

<template>
  <VPFeatures v-if="frontmatter.catalog" class="home-catalog" :features="frontmatter.catalog" />
</template>
