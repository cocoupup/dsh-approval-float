/* Preview-only bridge: stands in for `dshApprovalCard` inside a plain browser so the card can be
 * inspected without the Electron shell. Not loaded by `approval-card.html`. */
;(() => {
  const state = {
    revision: 1,
    cards: [
      {
        key: 'preview-approval',
        kind: 'approval',
        app: 'DeepSeek Harness',
        title: '命令审批',
        question: '是否允许执行该操作？',
        detail: 'workspace_write · 示例调用',
        detailShowLabel: '查看详情',
        detailHideLabel: '收起详情',
        actions: [
          { id: 'allow', label: '允许', tone: 'primary' },
          { id: 'allow-session', label: '本会话允许' },
          { id: 'reject', label: '拒绝', tone: 'danger' },
        ],
        cancelAction: 'reject',
        showMark: true,
        showMore: false,
        closable: true,
      },
    ],
  }
  const listeners = new Set()
  window.dshApprovalCard = {
    status: () => Promise.resolve(state),
    respond: (revision, key, action) => {
      console.log('respond', revision, key, action)
      return Promise.resolve(action)
    },
    resize: (revision, height) => console.log('resize', revision, height),
    dismiss: () => Promise.resolve(true),
    pointer: (inside) => console.log('pointer', inside),
    subscribe: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
})()
