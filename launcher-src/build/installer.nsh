; Antes la app se llamaba "Apokelipsis Launcher" y el acceso directo "Apokelipsis".
; Al actualizar se borran los accesos y el .exe viejos para que no quede un icono roto.
!macro customInstall
  Delete "$DESKTOP\Apokelipsis.lnk"
  Delete "$SMPROGRAMS\Apokelipsis.lnk"
  Delete "$INSTDIR\Apokelipsis Launcher.exe"
!macroend
