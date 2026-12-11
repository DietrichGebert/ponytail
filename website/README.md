# Nexor AI — clon landing (mirror)

Clon fiel del landing [getnexor.ai/es](https://www.getnexor.ai/es): HTML + bundles reales (React, three.js, CSS, fuentes Geist, imágenes) descargados desde su sitio público. Mismas animaciones y diseño.

- **Contenido:** `index.html` + `assets/` (57 archivos: JS/CSS/woff2/img).
- **Uso:** servir desde esta carpeta (rutas `/assets/` absolutas):
  ```
  python3 -m http.server 8777
  ```
  Abrir http://localhost:8777/
- Datos dinámicos (Supabase) apuntan al backend real y pueden no cargar offline; las animaciones three.js corren localmente.
- Fines de demostración. Marca y contenido pertenecen a Nexor AI.
