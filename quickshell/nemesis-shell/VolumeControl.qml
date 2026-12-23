pragma ComponentBehavior: Bound

import QtQuick

Row {
    id: control

    required property var audio
    enabled: !!audio

    function adjust(direction: int) {
        audio.volume = Math.max(0, Math.min(1, audio.volume + direction * 0.05));
    }

    Repeater {
        model: 3

        MouseArea {
            id: button

            required property int index
            width: index === 1 ? 64 : 24
            height: control.height
            hoverEnabled: true
            cursorShape: Qt.PointingHandCursor
            onClicked: {
                if (index === 1)
                    control.audio.muted = !control.audio.muted;
                else
                    control.adjust(index - 1);
            }
            onWheel: wheel => {
                if (wheel.angleDelta.y)
                    control.adjust(Math.sign(wheel.angleDelta.y));
            }

            Text {
                anchors.centerIn: parent
                text: {
                    if (button.index !== 1)
                        return button.index === 0 ? "-" : "+";
                    if (!control.audio)
                        return "vol --";
                    return (control.audio.muted ? "mute " : "vol ") + Math.round(control.audio.volume * 100) + "%";
                }
                color: button.containsMouse ? "#d2ad68" : button.index === 1 ? "#d8d4ca" : "#b89254"
                font.family: "Cozette1x"
                renderType: Text.NativeRendering
                font.pixelSize: 12
            }
        }
    }
}
