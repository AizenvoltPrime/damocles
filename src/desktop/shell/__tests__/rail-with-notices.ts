import { defineComponent, h, shallowRef, type AllowedComponentProps, type PropType, type VNodeProps } from 'vue';
import ProjectRail from '../components/ProjectRail.vue';
import SidebarNotices from '../components/SidebarNotices.vue';
import type { RailNotices } from '../components/sidebar-notices';
import { createWslReopens } from '../components/wsl-reopen';

type RailProps = Omit<InstanceType<typeof ProjectRail>['$props'], keyof VNodeProps | keyof AllowedComponentProps | 'onNotices' | 'wslReopens'>;

/** The project rail with the work column's notices card it reports to, sharing one WSL reopen state, as Sidebar.vue wires them. */
export const RailWithNotices = defineComponent((props: RailProps) => {
  const notices = shallowRef<RailNotices>({ lookSaved: '' });
  const wslReopens = createWslReopens(props.api);
  return () => h('div', [
    h(ProjectRail, { ...props, wslReopens, onNotices: (next: RailNotices) => { notices.value = next; } }),
    h(SidebarNotices, { api: props.api, host: undefined, rail: notices.value, wsl: undefined, wslReopens }),
  ]);
}, {
  props: {
    api: { type: Object as PropType<RailProps['api']>, required: true },
    projects: { type: Array as PropType<RailProps['projects']>, required: true },
    selectedKey: { type: String as PropType<RailProps['selectedKey']>, required: false, default: undefined },
    hosts: { type: Array as PropType<RailProps['hosts']>, required: true },
    view: { type: String as PropType<RailProps['view']>, required: true },
    groups: { type: Object as PropType<RailProps['groups']>, required: true },
    platform: { type: String as PropType<RailProps['platform']>, required: true },
    relocationNotice: { type: Object as PropType<RailProps['relocationNotice']>, required: false, default: undefined },
  },
});
