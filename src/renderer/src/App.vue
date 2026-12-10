<template>
  <div class="app-layout" :class="{ collapsed: sidebarCollapsed }">
    <!-- 顶部标题通栏（全宽） -->
    <header class="titlebar">
      <div class="titlebar-logo">
        <img src="@/assets/app-logo.png" alt="X铺子" width="24" height="24" />
        <span class="titlebar-brand">X铺子</span>
        <span class="titlebar-sep">-</span>
        <span class="titlebar-title">视频字幕擦除工具</span>
      </div>
    </header>

    <!-- 左侧菜单（紧接标题栏下方） -->
    <aside class="sidebar">
      <!-- 菜单 -->
      <el-menu
        :default-active="route.path"
        :collapse="sidebarCollapsed"
        :collapse-transition="false"
        class="sidebar-menu"
        router
        background-color="transparent"
        text-color="var(--xp-text-2)"
        active-text-color="var(--xp-gold-500)"
      >
        <el-menu-item index="/">
          <el-icon><HomeFilled /></el-icon>
          <template #title>首页</template>
        </el-menu-item>
        <el-menu-item index="/erase">
          <el-icon><EditPen /></el-icon>
          <template #title>擦除</template>
        </el-menu-item>
        <el-menu-item index="/settings">
          <el-icon><Setting /></el-icon>
          <template #title>设置</template>
        </el-menu-item>
      </el-menu>

      <!-- 底部：左侧版本+激活状态 | 右侧主题切换 -->
      <div class="sidebar-footer">
        <button class="collapse-btn" :title="sidebarCollapsed ? '展开菜单' : '收起菜单'" @click="sidebarCollapsed = !sidebarCollapsed">
          <el-icon :size="16"><Fold v-if="!sidebarCollapsed" /><Expand v-else /></el-icon>
        </button>
        <div class="footer-row main-row" v-if="!sidebarCollapsed">
          <!-- 左侧：版本号 + 激活状态合并显示 -->
          <div class="footer-left">
            <button class="status-btn" :class="{ active: lic.activated }" @click="$router.push('/settings')" title="点击查看授权状态">
              <el-icon :size="12" style="margin-right:2px"><CircleCheckFilled v-if="lic.activated" /><WarningFilled v-else /></el-icon>
              <span>{{ lic.activated ? '永久 v' + version : '试用版v' + version }}</span>
            </button>
          </div>
          <!-- 右侧：主题切换 -->
          <div class="footer-right">
            <button class="icon-btn" @click="toggleDark" :title="isDark ? '切换到亮色' : '切换到深色'">
              <el-icon :size="16"><Moon v-if="!isDark" /><Sunny v-else /></el-icon>
            </button>
          </div>
        </div>
        <div class="footer-row collapsed" v-else>
          <el-icon :size="14" :title="lic.activated ? lic.plan : '试用版（点击查看）'"
                :style="{ color: lic.activated ? '#16a34a' : '#d97706', cursor: 'pointer', margin: '4px 0' }"
                @click="$router.push('/settings')">
            <CircleCheckFilled v-if="lic.activated" />
            <WarningFilled v-else />
          </el-icon>
          <button class="icon-btn" @click="toggleDark" :title="isDark ? '切换到亮色' : '切换到深色'">
            <el-icon :size="16"><Moon v-if="!isDark" /><Sunny v-else /></el-icon>
          </button>
        </div>
      </div>
    </aside>

    <!-- 右侧 -->
    <main class="main-area">
      <section class="content">
        <router-view v-slot="{ Component }">
          <transition name="fade" mode="out-in">
            <component :is="Component" />
          </transition>
        </router-view>
      </section>
    </main>
  </div>
</template>

<script setup lang="ts">
import { ref, onMounted, watch } from 'vue'
import { useRoute } from 'vue-router'
import { Moon, Sunny, Fold, Expand, CircleCheckFilled, WarningFilled } from '@element-plus/icons-vue'
import { useLicenseStore } from '@/stores/license'

const route = useRoute()
const version = ref('0.1.0')
const lic = useLicenseStore()

const sidebarCollapsed = ref(true)
const isDark = ref(false)
const DARK_KEY = 'xp.theme.dark'

function applyDark(v: boolean) {
  isDark.value = v
  document.documentElement.classList.toggle('dark', v)
  try { localStorage.setItem(DARK_KEY, v ? '1' : '0') } catch {}
  // 通过 IPC 通知主进程切换 titleBarOverlay 配色
  window.api.app.setTitleBarOverlay(v).catch(() => {})
}

function toggleDark() { applyDark(!isDark.value) }

onMounted(async () => {
  try { version.value = await window.api.app.getVersion() } catch {}
  try {
    const saved = localStorage.getItem(DARK_KEY)
    if (saved === '1') applyDark(true)
  } catch {}
  await lic.refresh()
})

watch(() => route.path, () => { /* 不自动展开 */ })
</script>

<style>
/* ========== 布局 ========== */
.app-layout {
  display: grid;
  grid-template-columns: 208px 1fr;
  grid-template-rows: 42px 1fr;
  grid-template-areas:
    "titlebar titlebar"
    "sidebar  main";
  height: 100vh;
  background: var(--xp-bg);
  transition: grid-template-columns 0.25s cubic-bezier(0.4, 0, 0.2, 1);
}
.app-layout.collapsed { grid-template-columns: 64px 1fr; }

/* ========== 顶部通栏 ========== */
.titlebar {
  grid-area: titlebar;
  background: var(--xp-surface);
  border-bottom: 1px solid var(--xp-border-light);
  display: flex; align-items: center;
  -webkit-app-region: drag; user-select: none;
  padding: 0 16px;
}
.titlebar-logo {
  display: flex; align-items: center; gap: 8px;
}
.titlebar-brand {
  font-size: 14px; font-weight: 700; color: var(--xp-text);
}
.titlebar-sep { color: var(--xp-text-4); }
.titlebar-title {
  font-size: 13px; color: var(--xp-text-3); letter-spacing: 0.3px;
}

/* ========== 侧边栏 ========== */
.sidebar {
  grid-area: sidebar;
  background: var(--xp-surface);
  border-right: 1px solid var(--xp-border-light);
  display: flex;
  flex-direction: column;
  -webkit-app-region: no-drag;
  overflow: hidden;
  min-width: 0;
}

.sidebar-menu {
  flex: 1; border-right: none !important; padding: 12px 8px;
  transition: all 0.25s;
  overflow-y: auto;
}
.app-layout.collapsed .sidebar-menu { padding: 12px 0; }

.sidebar-menu :deep(.el-menu-item) {
  height: 42px; line-height: 42px; border-radius: 8px;
  margin-bottom: 2px; font-size: 14px; font-weight: 500;
  padding-left: 16px !important;
  color: var(--xp-text-2) !important;
  transition: all 0.15s;
}
.sidebar-menu :deep(.el-menu-item:hover) {
  background: var(--xp-surface-hover); color: var(--xp-text) !important;
}
.sidebar-menu :deep(.el-menu-item.is-active) {
  background: var(--xp-primary);
  color: #fff !important;
  font-weight: 600;
}
.app-layout.collapsed .sidebar-menu :deep(.el-menu-item.is-active) {
  background: var(--xp-primary);
}
.sidebar-menu :deep(.el-menu-item .el-icon) {
  font-size: 17px; margin-right: 8px;
}
.app-layout.collapsed .sidebar-menu :deep(.el-menu-item .el-icon) {
  margin-right: 0; font-size: 18px;
}

/* ========== 底部 ========== */
.sidebar-footer {
  border-top: 1px solid var(--xp-border-light);
  flex-shrink: 0;
  padding: 10px 14px 14px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  position: relative;
}
.footer-row { display: flex; align-items: center; gap: 10px; }
.footer-row.main-row { justify-content: space-between; }
.footer-row.collapsed { justify-content: center; padding: 4px 0; gap: 6px; }

.footer-left { display: flex; align-items: center; gap: 10px; flex-shrink: 0; overflow: hidden; }
.footer-right { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }

.icon-btn {
  width: 30px; height: 30px; border-radius: 8px;
  border: none; cursor: pointer; display: flex; align-items: center; justify-content: center;
  background: var(--xp-surface-hover); color: var(--xp-text-2);
  transition: all 0.15s; padding: 0;
}
.icon-btn:hover { background: var(--xp-primary); color: #fff; }

/* 激活状态徽章按钮 */
.status-btn {
  display: inline-flex; align-items: center; gap: 2px;
  padding: 4px 10px; border-radius: 12px;
  border: 1px solid #fde68a;
  background: #fffbeb; color: #d97706;
  font-size: 11px; font-weight: 600; cursor: pointer;
  transition: all 0.15s; white-space: nowrap;
}
.status-btn:hover { background: #fef3c7; }
.status-btn.active {
  border-color: #bbf7d0;
  background: #f0fdf4; color: #16a34a;
}
.status-btn.active:hover { background: #dcfce7; }

.version { font-size: 11px; color: var(--xp-text-3); flex: 1; text-align: right; }

/* 折叠按钮：底部中央 */
.collapse-btn {
  align-self: center;
  width: 28px; height: 28px; border-radius: 50%;
  border: 1px solid var(--xp-border);
  background: var(--xp-surface); color: var(--xp-text-2);
  cursor: pointer; display: flex; align-items: center; justify-content: center;
  box-shadow: 0 1px 4px rgba(0,0,0,0.08);
  transition: all 0.15s; padding: 0;
}
.collapse-btn:hover { background: var(--xp-primary); color: #fff; border-color: var(--xp-primary); }

/* ========== 右侧 ========== */
.main-area {
  grid-area: main;
  display: flex; flex-direction: column; min-width: 0; overflow: hidden;
}

.content {
  flex: 1; overflow-y: auto;
  background: var(--xp-bg);
  padding: 24px;
}

/* 路由切换动画 */
.fade-enter-active, .fade-leave-active {
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.fade-enter-from { opacity: 0; transform: translateY(6px); }
.fade-leave-to { opacity: 0; transform: translateY(-6px); }
</style>
