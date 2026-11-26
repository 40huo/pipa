import { defineConfig } from "vite"
import { tanstackStart } from "@tanstack/react-start/plugin/vite"
import viteReact from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"

/** 开发时后端端口；bun start 在 7420，隔离测试实例可用环境变量改指 7421。 */
const apiTarget = process.env.PIPA_API ?? "http://127.0.0.1:7420"

const config = defineConfig({
  resolve: { tsconfigPaths: true },
  plugins: [tailwindcss(), tanstackStart({ spa: { enabled: true } }), viteReact()],
  server: {
    proxy: {
      "/api": {
        target: apiTarget,
        changeOrigin: true,
        // 后端校验 Host/Origin，代理时去掉浏览器的 Origin 头即可通过。
        configure: (proxy) => {
          proxy.on("proxyReq", (proxyReq) => proxyReq.removeHeader("origin"))
        },
      },
    },
  },
  environments: {
    client: {
      build: {
        // 客户端产物落到仓库根的 web-dist（web/ 上一级），由 Hono 托管。
        outDir: "../web-dist",
        emptyOutDir: true,
      },
    },
  },
})

export default config
