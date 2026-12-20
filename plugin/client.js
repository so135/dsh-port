window.__ModuleLoader__.load({
  id: 'dsh-port',
  factory(require) {
    const DICTS = {
      zh: {
        'menu.export': '导出为迁移包（dsh-port）',
        'menu.exportHint': '把本会话连同附件和工作区产物打包下载',
      },
      en: {
        'menu.export': 'Export as port bundle',
        'menu.exportHint': 'Download this session with its attachments and workspace files',
      },
    };
    return {
      inject: ['contextMenus', 'locale'],
      apply(ctx) {
        // 字典与菜单项都随插件生命周期注册/清理，插件卸载后不留监听。
        ctx.effect(() => ctx.locale.register('dsh-port', DICTS), 'dsh-port: client dictionaries');
        const t = ctx.locale.bind('dsh-port');
        const label = () => {
          try {
            return t('menu.export');
          } catch {
            return '导出为迁移包（dsh-port）';
          }
        };
        ctx.effect(() => ctx.contextMenus.register({
          id: 'dsh-port.export',
          target: 'sessionHeader',
          order: 150,
          resolve: ({ sessionId }) => [{
            id: 'export',
            label: label(),
            run: () => {
              // 与内置 /export 同一条思路：把 Host 路由交给浏览器下载管理器。
              const id = String(sessionId);
              const anchor = document.createElement('a');
              anchor.href = `api/dsh-port.export?sessionId=${encodeURIComponent(id)}`;
              anchor.download = `dsh-port-${id.replace(/[^A-Za-z0-9_-]/g, '_')}.zip`;
              anchor.click();
            },
          }],
        }), 'dsh-port: session header export action');
      },
    };
  },
});
