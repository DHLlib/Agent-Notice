window.__ModuleLoader__.load({
  id: '@local/passport-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function PassportIcon() {
      return h('svg', {
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
      }, [
        h('rect', { key: 'r', x: 2.5, y: 1.5, width: 11, height: 13, rx: 2 }),
        h('path', { key: 'p', d: 'M5 4.5h6M5 7.5h6M5 10.5h3' }),
      ])
    }

    function PassportSettings() {
      const [health, setHealth] = React.useState(null)
      const [message, setMessage] = React.useState('')
      const [busy, setBusy] = React.useState(false)

      React.useEffect(() => {
        let live = true
        fetch('/passport/api/health', { cache: 'no-store' })
          .then((response) => response.json())
          .then((data) => { if (live) setHealth(data) })
          .catch(() => { if (live) setHealth(null) })
        return () => { live = false }
      }, [])

      const openSetup = async () => {
        setBusy(true)
        setMessage('正在调用系统浏览器…')
        try {
          const response = await fetch('/passport/api/open', { method: 'POST' })
          const data = await response.json()
          if (!response.ok || !data.ok) throw new Error(data.error || `HTTP ${response.status}`)
          setMessage('已在系统浏览器打开配置页。')
        } catch (error) {
          setMessage(`打开失败：${error?.message || error}`)
        } finally {
          setBusy(false)
        }
      }

      const buttonStyle = {
        padding: '6px 12px',
        border: '1px solid currentColor',
        borderRadius: 8,
        background: 'transparent',
        color: 'inherit',
        cursor: busy ? 'wait' : 'pointer',
        font: 'inherit',
        opacity: busy ? 0.6 : 1,
      }

      return h('div', { style: { display: 'grid', gap: 10, maxWidth: 560 } }, [
        h('p', { key: 'desc', style: { margin: 0, opacity: 0.75 } },
          'Web Serial 只能在系统 Chrome 或 Edge 中工作；DSH 内置浏览器使用 app://，不能直接完成配网。'),
        h('p', { key: 'state', style: { margin: 0 } },
          health
            ? `设备：${health.configured ? health.deviceUrl : '尚未配置'}`
            : '设备：读取中…'),
        h('button', {
          key: 'open',
          type: 'button',
          disabled: busy,
          onClick: openSetup,
          style: buttonStyle,
        }, '在系统浏览器打开配置页'),
        message ? h('p', { key: 'msg', role: 'status', style: { margin: 0 } }, message) : null,
      ])
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        try {
          ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
            name: 'settings.section.icon',
            id: 'passport-setup',
          }, PassportIcon))
        } catch {}
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'passport-setup',
            order: 60,
            label: 'AI Passport',
          }, PassportSettings))
        } catch {}
      },
    }
  },
})
