/** Tailwind compilado (antes Play CDN en el navegador). Regenerar con: npm run build:css */
module.exports = {
  content: ['./views/**/*.html', './public/**/*.js', '!./public/vendor/**', '!./public/css/**'],
  theme: {
    extend: {
      fontFamily: {
        brand: ['"Proxima Nova"', 'Inter', '-apple-system', 'Helvetica Neue', 'Helvetica', 'Roboto', 'Arial', 'sans-serif'],
      },
      colors: {
        brand: {
          bg: '#F8FAF8',
          primary: '#26B488',
          'primary-hover': '#1FA078',
          mint: '#A0E1C9',
          'mint-dark': '#1B5E4B',
          dark: '#1E293B',
          muted: '#64748B',
          bar: '#52585B',
          'bar-light': '#4B5563',
        },
      },
    },
  },
  plugins: [],
};
