window.__ModuleLoader__.load({
  id: '@local/passport-dsh',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    function SetupButton() {
      return h('button', {
        type: 'button',
        title: 'Open AI Passport setup page',
        'aria-label': 'Open AI Passport setup page',
        onClick: () => window.open(`${window.location.origin}/passport`, '_blank', 'noopener'),
        style: {
          color: 'inherit',
          background: 'transparent',
          border: '1px solid currentColor',
          borderRadius: 999,
          padding: '4px 10px',
          cursor: 'pointer',
          font: 'inherit',
          opacity: 0.8,
        },
      }, 'Passport')
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'passport-setup',
          order: 20,
        }, SetupButton))
      },
    }
  },
})
