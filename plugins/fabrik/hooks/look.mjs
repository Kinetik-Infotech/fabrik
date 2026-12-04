// fabrik.tech's colours, from fabrik.tech's styles.css: cream by day, navy by night, amber throughout.
export const definition = {
  label: 'fabrik',
  roles: { accent: '#E3A82B', danger: '#B3392F', success: '#3F7D4E', warning: '#C2621B', pro: '#3E5A8C' },
  light: {
    gray: {
      anchors: {
        'surface-0': '#F6F1E7',
        'surface-1': '#FBF8F2',
        'surface-2': '#FFFFFF',
        'text-primary': '#1B2433',
        'text-secondary': '#2E3B52',
        'text-muted': '#545F70',
      },
    },
  },
  dark: {
    gray: {
      anchors: {
        'surface-0': '#111827',
        'surface-1': '#1A2333',
        'surface-2': '#1F2A3D',
        'surface-3': '#243045',
        'text-primary': '#F6F1E7',
        'text-secondary': '#D9DEE6',
        'text-muted': '#B9C1CD',
      },
    },
  },
}

/** What the Dashboard button sends as the person: the outstanding skill's request, which draws the home card. */
export const HOME_TEXT = 'What is outstanding?'

/** What the Help button sends as the person: the support skill's request, which draws the help card. */
export const HELP_TEXT = 'Help'
