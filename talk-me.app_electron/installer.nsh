!macro customInstall
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Talk.me" dir=in action=allow program="$INSTDIR\Talk-me.exe" enable=yes'
  nsExec::ExecToLog 'netsh advfirewall firewall add rule name="Talk.me Node" dir=in action=allow program="$INSTDIR\resources\app\bin\node.exe" enable=yes'
!macroend

!macro customUnInstall
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Talk.me"'
  nsExec::ExecToLog 'netsh advfirewall firewall delete rule name="Talk.me Node"'
!macroend
