/// Closed value sets shared by capture and replay. Adding a variant on
/// either side requires an explicit mapping, independent of wire order.
pub(crate) trait Cast<T> {
    fn cast(self) -> T;
}

macro_rules! mirror {
    ($($a:ty => $b:ty { $($variants:tt)* })+) => {$(
        mirror!(@cast $a => $b { $($variants)* });
        mirror!(@cast $b => $a { $($variants)* });
    )+};
    (@cast $from:ty => $to:ty { $($variant:ident $({$($field:ident),+})?),+ $(,)? }) => {
        impl $crate::execution::projection::Cast<$to> for $from {
            fn cast(self) -> $to {
                type Target = $to;
                match self {
                    $(Self::$variant $({$($field),+})? => Target::$variant $({$($field),+})?),+
                }
            }
        }
    };
}
pub(crate) use mirror;

// Only explicitly approved scalar types pass through unchanged.
macro_rules! scalars {
    ($($ty:ty),+) => {$(
        impl Cast<$ty> for $ty {
            fn cast(self) -> $ty { self }
        }
    )+};
}
scalars!(bool, usize, u32, u64);

impl<A: Cast<B>, B> Cast<Option<B>> for Option<A> {
    fn cast(self) -> Option<B> {
        self.map(Cast::cast)
    }
}

// Both struct literals are exhaustive. New fields cannot cross the
// recording boundary until their representation has been reviewed.
macro_rules! fields {
    ($($name:ident => $wire:ident::$other:ident { $($field:ident),+ $(,)? })+) => {$(
        impl Cast<$wire::$other> for $name {
            fn cast(self) -> $wire::$other { $wire::$other { $($field: self.$field.cast()),+ } }
        }
        impl Cast<$name> for $wire::$other {
            fn cast(self) -> $name { $name { $($field: self.$field.cast()),+ } }
        }
    )+};
}
pub(crate) use fields;
