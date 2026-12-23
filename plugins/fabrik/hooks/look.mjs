const fabrik = {
  label: 'fabrik',
  roles: { danger: '#B3392F', success: '#3F7D4E', warning: '#C2621B', pro: '#3E5A8C' },
  light: {
    roles: { accent: '#141414' },
    gray: {
      anchors: {
        'surface-0': '#F7F8FA',
        'surface-1': '#FBFCFD',
        'surface-2': '#FFFFFF',
        'text-primary': '#141414',
        'text-secondary': '#2B3038',
        'text-muted': '#5B6470',
      },
    },
  },
  dark: {
    roles: { accent: '#F2F3F5' },
    gray: {
      anchors: {
        'surface-0': '#0E0F11',
        'surface-1': '#141619',
        'surface-2': '#17191C',
        'surface-3': '#1D2024',
        'text-primary': '#F2F3F5',
        'text-secondary': '#D5D8DD',
        'text-muted': '#A3AAB4',
      },
    },
  },
}

const beagle = {
  label: 'Beagle',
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

export const DEFINITIONS = { fabrik, beagle }

export const definitionFor = brand => (brand === 'beagle' ? beagle : fabrik)

export const definition = fabrik

export const HOME_TEXT = 'What is outstanding?'

export const HELP_TEXT = 'Help'
