import { createRouter, createWebHashHistory } from 'vue-router'

const routes = [
  { path: '/', component: () => import('@/views/Home.vue') },
  { path: '/erase', component: () => import('@/views/Erase.vue') },
  { path: '/settings', component: () => import('@/views/Settings.vue') },
]

export default createRouter({
  history: createWebHashHistory(),
  routes,
})
