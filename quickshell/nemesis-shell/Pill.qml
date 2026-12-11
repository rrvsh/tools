import QtQuick

Rectangle {
    id: root

    property alias text: label.text
    property int maximumWidth: 0

    implicitWidth: maximumWidth > 0 ? Math.min(label.implicitWidth + 16, maximumWidth) : label.implicitWidth + 16
    implicitHeight: label.implicitHeight + 6
    radius: 9999
    color: "#000000"
    border.color: "#ffffff"
    border.width: 1

    Text {
        id: label

        width: Math.max(root.width - 16, 0)
        anchors.centerIn: parent
        horizontalAlignment: Text.AlignHCenter
        elide: Text.ElideRight
        color: "#ffffff"
        font.family: "Monocraft"
        font.pixelSize: 12
        font.weight: Font.Normal
    }
}
