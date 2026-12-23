pragma ComponentBehavior: Bound

import QtQuick

Row {
    id: control

    required property var audio
    property bool headphones: false
    readonly property bool hovered: barHover.hovered
    signal toggleMixer
    enabled: !!audio

    HoverHandler {
        id: barHover
    }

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
            acceptedButtons: index === 1 ? Qt.LeftButton | Qt.RightButton : Qt.LeftButton
            onClicked: mouse => {
                if (index !== 1)
                    control.adjust(index - 1);
                else if (mouse.button === Qt.RightButton)
                    control.audio.muted = !control.audio.muted;
                else
                    control.toggleMixer();
            }
            onWheel: wheel => {
                if (wheel.angleDelta.y)
                    control.adjust(Math.sign(wheel.angleDelta.y));
            }

            Row {
                anchors.centerIn: parent
                spacing: 5

                Text {
                    visible: button.index === 1
                    text: control.headphones ? "\uf025" : "\uf028"
                    font: label.font
                    color: label.color
                    renderType: Text.NativeRendering

                    // Keep the device recognizable when muted, even at bitmap size.
                    Text {
                        anchors.centerIn: parent
                        visible: control.audio?.muted ?? false
                        text: "/"
                        font: label.font
                        color: label.color
                        style: Text.Outline
                        styleColor: "black"
                        renderType: Text.NativeRendering
                    }
                }
                Text {
                    id: label
                    text: button.index !== 1 ? (button.index === 0 ? "-" : "+") : (control.audio ? Math.round(control.audio.volume * 100) + "%" : "--")
                    color: button.containsMouse ? "#d2ad68" : button.index === 1 ? "#d8d4ca" : "#b89254"
                    font.family: "Cozette1x"
                    font.pixelSize: 12
                    renderType: Text.NativeRendering
                }
            }
        }
    }
}
