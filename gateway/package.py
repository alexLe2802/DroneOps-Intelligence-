"""Build the source gateway download served by the web app."""
from pathlib import Path
import zipfile
root=Path(__file__).resolve().parent
output=root.parent/'fe/public/downloads/droneops-gateway.zip'
output.parent.mkdir(parents=True,exist_ok=True)
with zipfile.ZipFile(output,'w',zipfile.ZIP_DEFLATED) as archive:
    files=(
        (root/'gateway.py','gateway.py'),
        (root/'flight_control.py','flight_control.py'),
        (root/'arducopter_recovery.py','arducopter_recovery.py'),
        (root/'arducopter47_adapter.py','arducopter47_adapter.py'),
        (root/'envelope_verifier.py','envelope_verifier.py'),
        (root/'fc_audit.py','fc_audit.py'),
        (root/'connect.py','connect.py'),
        (root/'connect-drone.sh','connect-drone.sh'),
        (root/'connect-drone.cmd','connect-drone.cmd'),
        (root/'connect-sitl.sh','connect-sitl.sh'),
        (root/'connect-sitl.cmd','connect-sitl.cmd'),
        (root/'requirements.txt','requirements.txt'),
        (root/'README.md','README.md'),
        (root/'droneops-gateway.service.example','droneops-gateway.service.example'),
        (root/'droneops-router.service.example','droneops-router.service.example'),
        (root/'install-jetson.sh','install-jetson.sh'),
        (root/'pair-jetson.sh','pair-jetson.sh'),
        (root.parent/'docs/drone-connection-guide.md','CONNECTION_SETUP.md'),
        (root.parent/'docs/mission-planner-sitl-guide.vi.md','SITL_SETUP.md'),
    )
    for source, name in files:
        # Fixed metadata makes the package reproducible.
        info=zipfile.ZipInfo('droneops-gateway/'+name,date_time=(2026,1,1,0,0,0))
        info.compress_type=zipfile.ZIP_DEFLATED
        mode=0o755 if name.endswith('.sh') else 0o644
        info.external_attr=mode<<16
        archive.writestr(info,source.read_bytes().replace(b'\r\n', b'\n'))
print('Gateway source download generated.')
(output.parent/'bootstrap-jetson.sh').write_bytes((root/'bootstrap-jetson.sh').read_bytes().replace(b'\r\n', b'\n'))
print('Jetson bootstrap download generated.')
