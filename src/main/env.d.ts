/** electron-vite の「?asset」付きの import（ファイルのパスになる） */
declare module '*?asset' {
  const path: string
  export default path
}

/** vite の「?raw」付きの import（ファイルの中身の文字列になる） */
declare module '*?raw' {
  const text: string
  export default text
}
