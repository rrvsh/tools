import QtQuick

Rectangle {
    id: root

    property bool railOnRight: false
    property real railInset: 0
    readonly property real railPosition: root.railOnRight ? width - 1 - root.railInset : root.railInset

    color: "#000000"

    Rectangle {
        x: root.railPosition
        width: 1
        color: "#b89254"
        anchors {
            top: parent.top
            bottom: parent.bottom
        }
    }
}
